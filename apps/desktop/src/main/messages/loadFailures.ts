import { ChannelNotFound, NotSignedIn, WorkspaceNotFound } from "@zeke/shared";
import { Effect } from "effect";
import type { SignedInSession } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { Cache } from "../cache/Cache.ts";
import type { ChannelKey } from "../channelKey.ts";
import type { Channels } from "../channels/Channels.ts";
import type { ChannelsCallFailure, SendMessageFailure } from "../ServerApi.ts";
import { forgetChannel, forgetWorkspace } from "./latestKnown.ts";
import type { StartedMessagesLoad } from "./messageLists.ts";
import { type MessagesState, refuseToken } from "./messagesState.ts";

/**
 * What a failed call of `Messages` (a load of the main list or of a
 * thread, or a send) says is out of date, and acting on it: a workspace
 * or channel gone for the person is taken away, a 401 hands the token to
 * `Accounts`. Built inside `Messages` over its state.
 */
export const makeLoadFailures = (deps: {
  readonly modifyState: <A>(
    modify: (current: MessagesState) => readonly [A, MessagesState],
  ) => Effect.Effect<A>;
  readonly cache: Cache["Service"];
  readonly channels: Channels["Service"];
  readonly isCurrentSession: (session: SignedInSession) => Effect.Effect<boolean>;
  /** Asks `Accounts`, the one place that drops a token, to check the accounts again. */
  readonly checkAccountsLater: Effect.Effect<void>;
}) => {
  const { modifyState, cache, channels, isCurrentSession, checkAccountsLater } = deps;
  const updateState = (update: (current: MessagesState) => MessagesState) =>
    modifyState((current) => [undefined, update(current)] as const);

  /**
   * What a failed call of `key`, sent with `token`, says is out of date: a
   * workspace or channel that is gone for the person is taken away (its
   * unsent messages stay queued, and are marked not sent when their send
   * is refused), and a 401 asks for the accounts to be checked again.
   * Returns whether the failure was one of these.
   *
   * A workspace or channel is taken away only while `token` is still the
   * token the account holds, checked before anything changes: a refusal
   * sent before a new sign-in says nothing about the newer session.
   */
  const repairAfter = (key: ChannelKey, token: string, failure: SendMessageFailure) =>
    Effect.gen(function* () {
      const session = { accountId: key.accountId, token };
      const gone = failure instanceof WorkspaceNotFound || failure instanceof ChannelNotFound;
      if (gone && !(yield* isCurrentSession(session))) {
        return false;
      }
      if (failure instanceof WorkspaceNotFound) {
        yield* updateState((current) => forgetWorkspace(current, key.accountId, key.workspaceId));
        yield* channels.workspaceGone(session, key.workspaceId);
        return true;
      }
      if (failure instanceof ChannelNotFound) {
        yield* updateState((current) => forgetChannel(current, key));
        yield* channels.channelGone(session, key.workspaceId, key.channelId);
        return true;
      }
      if (failure instanceof NotSignedIn) {
        yield* updateState((current) => refuseToken(current, token));
        yield* checkAccountsLater;
      }
      return false;
    });

  /**
   * After a failed load: logs it (`what` names the load), records the
   * failure with `finish`, and repairs what the failure says is out of
   * date. The view changes only if `finish` changed something (the load
   * was still the latest of its kind). `finish` is the function that
   * records any answer of the load, so it also says what the answer leaves
   * to start: a failure starts nothing.
   *
   * A workspace or channel found gone is acted on even for a load that is
   * no longer the latest (the person switched channels while it was out),
   * so the cache keeps nothing the server just refused. Only while the
   * load's token is still the token the account holds (`repairAfter`,
   * `Channels` and `Workspaces` check that), so a denial from before a new
   * sign-in cannot take away access the newer session has. And a channel
   * is not taken away when its workspace's channel list was saved since
   * the load was sent (`channelSavesBefore`): that list may be newer than
   * the refusal (the person was added back), and the next list load
   * settles it either way.
   *
   * The trade-off of that last rule: a list the server sent before the
   * removal, but saved after the request went out, also makes the late
   * refusal ignored. The channel then stays in the list and the cache
   * until the next list load, or the next answer of the latest sequences
   * (`keepOnlyChannels`), takes it away.
   */
  const loadFailed = (
    what: string,
    load: Omit<StartedMessagesLoad, "load">,
    channelSavesBefore: number,
    failure: ChannelsCallFailure,
    finish: (current: MessagesState) => readonly [unknown, MessagesState],
  ) =>
    Effect.gen(function* () {
      yield* Effect.logWarning(`${what} failed: ${describeFailure(failure)}`);
      const wasLatest = yield* modifyState((current) => {
        const [, next] = finish(current);
        return [next !== current, next] as const;
      });
      if (wasLatest) {
        yield* repairAfter(load, load.token, failure);
        return;
      }
      // `repairAfter` checks the token.
      const lateGone =
        failure instanceof WorkspaceNotFound ||
        (failure instanceof ChannelNotFound &&
          (yield* cache.channelSaves(load.accountId, load.workspaceId)) === channelSavesBefore);
      if (lateGone) {
        yield* repairAfter(load, load.token, failure);
      }
    });

  return { repairAfter, loadFailed };
};
