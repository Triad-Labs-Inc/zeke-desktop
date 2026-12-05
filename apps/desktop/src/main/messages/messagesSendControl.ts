import type { Message } from "@zeke/shared";
import { Clock, Effect, Fiber, FiberMap, Option, Ref, type Scope } from "effect";
import type { Accounts, SignedInSession } from "../accounts/Accounts.ts";
import type { Cache } from "../cache/Cache.ts";
import { asPosition, isPlaced, type PlacedMessage, sentStretch } from "../cache/messageRuns.ts";
import type { UnsentMessage } from "../cache/unsentMessages.ts";
import type { ChannelKey } from "../channelKey.ts";
import {
  followRefusals,
  noTokenDoubts,
  refusedOnSend,
  type TokenDoubts,
  tokenWorked,
} from "../tokenDoubts.ts";
import { withChangedMessagesIn } from "./changeCatchUp.ts";
import { type CatchUpStep, finishSavedSend, savedSendShown } from "./messageLists.ts";
import {
  confirmToken,
  isOnScreen,
  markOffline,
  markSending,
  type MessagesState,
} from "./messagesState.ts";
import { makeSendPauses } from "./sendPauses.ts";
import { channelsWaitingIn, sendRetryPause } from "./sendQueue.ts";

/** A paused workspace of an account, for its timer (`pauseTimers`); ids hold no space. */
const pauseTimerKey = (accountId: string, workspaceId: string) => `${accountId} ${workspaceId}`;

/**
 * The send queue's shared bookkeeping and timers: reachability, session
 * doubts (`TokenDoubts`), retry and workspace-pause timers, queue-read
 * backoff, and saved sends waiting for the channel on screen to show them
 * (`savedNotShown`). Built inside `Messages` over its state.
 */
export const makeMessagesSendControl = (deps: {
  readonly state: Ref.Ref<MessagesState>;
  readonly updateState: (update: (current: MessagesState) => MessagesState) => Effect.Effect<void>;
  readonly settleAndPublish: Effect.Effect<void>;
  readonly accounts: Accounts["Service"];
  readonly cache: Cache["Service"];
  readonly scope: Scope.Scope;
  readonly isCurrentSession: (session: SignedInSession) => Effect.Effect<boolean>;
  readonly flushAccount: (
    accountId: string,
    byPerson: boolean,
    preferred?: ChannelKey,
  ) => Effect.Effect<boolean>;
  readonly probePaused: (accountId: string, workspaceId: string) => Effect.Effect<void>;
  readonly runCheck: (step: CatchUpStep | undefined) => Effect.Effect<void>;
  readonly checkForNewer: Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const {
      state,
      updateState,
      settleAndPublish,
      accounts,
      cache,
      scope,
      isCurrentSession,
      flushAccount,
      probePaused,
      runCheck,
      checkForNewer,
    } = deps;

    // - each account's failed tries in a row, for the pause, and one timer
    //   per account that tries again after a failure (`sendQueue.ts`);
    const failedTries = new Map<string, number>();
    const retryTimers = yield* FiberMap.make<string>();
    // - the messages the server saved that the run on screen could not take
    //   yet (`left-out` of `finishSavedSend`), by `clientMessageId`: shown as
    //   being sent, still in the queue, but holding up no other message of
    //   their channel (`nextToSend`) and counted nowhere as unsent, until the
    //   list shows them (the run reaches them, and a plain reply's open
    //   thread holds it: `savedSendShown`) or their channel leaves the
    //   screen (`settleSavedSends`); a load that fails, of the channel or of
    //   the reply's thread, leaves them waiting, shown, for the next one (a
    //   thread whose load failed stays `stale`, so the channel's next answer
    //   loads it too). The view keeps each shown until then, even
    //   once the page that brings it took it out of the queue before the
    //   state took the page (`queueShownIn`), so it never leaves the screen
    //   for a frame, nor shows twice;
    const savedNotShown = new Map<
      string,
      {
        readonly key: ChannelKey;
        readonly message: PlacedMessage;
        readonly entry: UnsentMessage;
      }
    >();
    // - for each account, how many calls succeeded this run (with any of its
    //   sessions), and the session and the clock's time of the last one, so
    //   an unexpected answer knows whether the server answers other calls
    //   of the session it was sent with (`noteSuccess`);
    const successes = new Map<string, { count: number; token: string; at: number }>();
    // - the token each `signed-in` account was last seen with, so its
    //   confirmation by `Accounts` counts as one success (`accountsChanged`);
    const confirmedTokens = new Map<string, string>();
    // - sending in each workspace of each account: how many sends there
    //   succeeded, and whether it is paused, with the pause's tries and its
    //   chosen channel (`sendPauses.ts`), and one timer per paused workspace
    //   for its next try, by `pauseTimerKey` (`schedulePausedProbe`);
    const sendPauses = makeSendPauses();
    const pauseTimers = yield* FiberMap.make<string>();
    // - while an account's file may hold unsent messages not read yet
    //   (`Cache.queueUnread`), one timer per account that looks again, with
    //   its own count of tries, so that wait never lengthens the pause after
    //   a failed send (`waitForQueueRead`);
    const unreadTries = new Map<string, number>();
    const unreadTimers = yield* FiberMap.make<string>();
    // - what is known of the tokens refused with a 401, per token
    //   (`TokenDoubts`: when sending goes on by itself again).
    let tokenDoubts: TokenDoubts = noTokenDoubts;
    // Who hears that the server answered an account's call, or its live
    // connection came back (`followReachable`): the attachments' uploads.
    const reachableListeners: Array<(accountId: string) => Effect.Effect<void>> = [];

    /**
     * The queue of the account on screen as the view shows it: a saved send
     * of it waiting to be shown (`savedNotShown`) stays until the list shows
     * it (`savedSendShown`), from the queue or, once a page took it out, from
     * its entry; then the message shows in the list instead, in the same
     * view.
     */
    const queueShownIn = (
      current: MessagesState,
      accountId: string,
      queue: ReadonlyArray<UnsentMessage>,
    ) => {
      const reached = (clientMessageId: string) => {
        const saved = savedNotShown.get(clientMessageId);
        return saved !== undefined && savedSendShown(current, saved);
      };
      const queued = new Set(queue.map((entry) => entry.clientMessageId));
      return [
        ...queue.filter((entry) => !reached(entry.clientMessageId)),
        ...[...savedNotShown.values()]
          .filter(
            (saved) =>
              saved.key.accountId === accountId &&
              !queued.has(saved.entry.clientMessageId) &&
              !reached(saved.entry.clientMessageId),
          )
          .map((saved) => saved.entry),
      ];
    };

    /** Tells `reachableListeners` that the server answered a call of `accountId`. */
    const tellReachable = (accountId: string) =>
      Effect.forEach(reachableListeners, (follower) => follower(accountId), { discard: true });

    const followReachable = (follower: (accountId: string) => Effect.Effect<void>) =>
      Effect.sync(() => {
        reachableListeners.push(follower);
      });

    /**
     * The account's session to send with: only while it is `signed-in`, and
     * not with a token the server answered 401 for (`refusedTokens`, or
     * doubted: `TokenDoubts`) unless the person asked (`byPerson`: a send, Try
     * again, the window's focus), so a server that disagrees with itself is
     * not asked again and again.
     */
    const sendingSession = (accountId: string, byPerson: boolean) =>
      Effect.gen(function* () {
        const session = (yield* accounts.signedInSessions).find(
          (candidate) => candidate.accountId === accountId,
        );
        if (session === undefined) {
          return undefined;
        }
        if (
          !byPerson &&
          ((yield* Ref.get(state)).refusedTokens.has(session.token) ||
            tokenDoubts.doubted.has(session.token))
        ) {
          return undefined;
        }
        return session;
      });

    /**
     * The message `clientMessageId` of `key`, saved as `message`, leaves the
     * queue and is no longer being sent: the cache takes the send's answer
     * as the run there allows (`Cache.saveMessages`), which takes it out of
     * the queue in the same write. Where a saved send that is shown stops
     * being sent (`finishSavedSend` leaves it marked; an older server's
     * answer and a send saved then deleted clear it themselves), so it is
     * never in the queue unmarked, where `nextToSend` could choose it again.
     */
    const leaveQueue = (key: ChannelKey, clientMessageId: string, message: PlacedMessage) =>
      Effect.andThen(
        cache.saveMessages(key, sentStretch(message)),
        updateState((current) => markSending(current, clientMessageId, false)),
      );

    /**
     * The saved sends waiting to be shown (`savedNotShown`) that the list now
     * shows leave the queue (`savedSendShown`): the load that brought the run
     * to them showed them, and a plain reply's open thread holds it. So do
     * those of a channel no longer on screen, which its next open loads. One
     * the list does not show yet stays shown as being sent until it does,
     * however many loads fail first: it is saved, and marked so, so it is
     * never sent again (`nextToSend` skips it).
     */
    const settleSavedSends: Effect.Effect<void> = Effect.gen(function* () {
      const current = yield* Ref.get(state);
      for (const [clientMessageId, saved] of savedNotShown) {
        if (!isOnScreen(current, saved.key) || savedSendShown(current, saved)) {
          savedNotShown.delete(clientMessageId);
          yield* leaveQueue(saved.key, clientMessageId, saved.message);
        }
      }
    });

    /**
     * Records the server's answer to the send of `entry` with `token`: the
     * message saved. It leaves the queue in the same step that adds it to
     * the list (`Cache.saveMessages`, then `addMessages` through
     * `finishSavedSend`), so the window never sees it twice. One the run
     * cannot take is left out, here and in the cache (`joinRun`), and shown
     * as being sent until the load that brings it answers (`SavedSendStep`).
     */
    const recordSaved = (
      key: ChannelKey,
      entry: UnsentMessage,
      token: string,
      message: Message,
      latestPosition: number | undefined,
    ) =>
      Effect.gen(function* () {
        if (!isPlaced(message) || latestPosition === undefined) {
          // Acceptable only because 0.1.7 is released after the server reads
          // by position (the release order in `docs/operations/slack-bridge.md`).
          // An older server's answer, with no position: the message is saved,
          // but nowhere in the run by time. It leaves the queue, and the
          // channel on screen looks for newer messages, whose load fails
          // against such a server and keeps what the app has.
          yield* cache.deleteUnsent(key.accountId, [entry.clientMessageId]);
          yield* updateState((current) => markSending(current, entry.clientMessageId, false));
          if (isOnScreen(yield* Ref.get(state), key)) {
            yield* Effect.forkIn(checkForNewer, scope);
          }
          return;
        }
        const saved = {
          ...key,
          token,
          clientMessageId: entry.clientMessageId,
          message,
          latestPosition: asPosition(latestPosition),
        };
        // Not told to the window until the queue gave the message up too.
        const step = yield* Ref.modify(state, (current) => finishSavedSend(current, saved));
        switch (step.kind) {
          case "done":
            yield* leaveQueue(key, entry.clientMessageId, message);
            yield* Effect.forkIn(runCheck(step.reload), scope);
            return;
          case "left-out":
            // Shown as being sent until a load brings the run to it, and never
            // dropped before: the load may be out already (a notice of this
            // very message came first), and its caller catches up after it.
            // The queue goes on meanwhile.
            savedNotShown.set(entry.clientMessageId, { key, message, entry });
            // A load that answered between the answer and here reached it already.
            yield* settleSavedSends;
            yield* settleAndPublish;
            if (step.load !== undefined) {
              yield* Effect.forkIn(runCheck(step.load), scope);
            }
        }
      });

    /**
     * The server answered the send of `entry` with its message deleted: a
     * try whose answer was lost saved it, and it was deleted since (maybe on
     * another computer), so the server saved nothing again. It was sent, and
     * is gone: it leaves the queue, nothing new shows, and a copy held
     * anywhere takes the deleted one (`withChangedMessagesIn`, the cache's
     * `saveChanges`), as a change read would.
     */
    const recordSavedAndDeleted = (key: ChannelKey, entry: UnsentMessage, message: Message) =>
      Effect.gen(function* () {
        yield* cache.saveChanges(key, [message], undefined);
        yield* cache.deleteUnsent(key.accountId, [entry.clientMessageId]);
        yield* updateState((current) =>
          markSending(
            withChangedMessagesIn(current, key, [message], undefined),
            entry.clientMessageId,
            false,
          ),
        );
      });

    /**
     * The server answered a call of the account, so it is reachable: it no
     * longer counts as offline for sending, and the retry timer stops (a
     * caller that still needs one sets it again after). Returns whether it
     * counted as offline.
     */
    const markReachable = (accountId: string) =>
      Effect.gen(function* () {
        const wasOffline = yield* Ref.modify(state, (current) => [
          current.offline.has(accountId),
          markOffline(current, accountId, false),
        ]);
        if (wasOffline) {
          failedTries.delete(accountId);
          yield* FiberMap.remove(retryTimers, accountId);
          yield* settleAndPublish;
        }
        return wasOffline;
      });

    /**
     * A call of the account with `token` succeeded, or `Accounts` confirmed
     * the token: a sign that the server answers that session's calls (see
     * `unexpectedAnswerCounts`).
     */
    const noteSuccess = (accountId: string, token: string) =>
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        const count = (successes.get(accountId)?.count ?? 0) + 1;
        successes.set(accountId, { count, token, at });
      });

    /**
     * A send with `session` succeeded (`noteSuccess`). For the session the
     * account holds now, the server takes the token for sending again:
     * whatever a 401 left on it (refused, resumed once, doubted:
     * `TokenDoubts`) is forgotten, so sending goes on by itself again, and
     * the window stops saying the sign-in is being checked. Only a send: a
     * load that succeeds while sends get 401 is the server disagreeing with
     * itself, which the doubts are there for; forgetting them then would
     * bring back the loop they stop.
     */
    const sendSucceeded = (session: SignedInSession) =>
      Effect.gen(function* () {
        yield* noteSuccess(session.accountId, session.token);
        if (!(yield* isCurrentSession(session))) {
          return;
        }
        // Read and written with no `yield*` between, so no other fiber's
        // change to the doubts is lost.
        const doubts = tokenWorked(tokenDoubts, session.token);
        const wasDoubted = doubts !== tokenDoubts;
        tokenDoubts = doubts;
        const wasRefused = yield* Ref.modify(state, (current) => {
          const next = confirmToken(current, session.token);
          return [next !== current, next] as const;
        });
        if (wasDoubted || wasRefused) {
          yield* settleAndPublish;
          yield* flushAccount(session.accountId, false);
        }
      });

    /**
     * A load or a send of the account got an answer, of any kind: when the
     * account counted as offline, every waiting message goes now, in every
     * channel whose loop is not running (while it did not count as offline,
     * the channels' loops are running already). A probe's channel is still
     * running when its own answer comes, so this starts the others.
     */
    const serverAnswered = (accountId: string) =>
      Effect.gen(function* () {
        if (yield* markReachable(accountId)) {
          yield* flushAccount(accountId, false);
        }
        yield* tellReachable(accountId);
      });

    /**
     * A send of the account must be tried again later: one timer tries again
     * after a pause that grows with each failed try in a row
     * (`sendRetryPause`). With `offline`, the server could not be reached:
     * the account counts as offline, and the window says so. A timer already
     * set is left as it is, so channels failing together count as one try.
     * The timer only starts a flush, in its own fiber: stopping the timer
     * never stops a send.
     */
    const scheduleRetry = (accountId: string, offline: boolean) =>
      Effect.gen(function* () {
        if (offline) {
          yield* updateState((current) => markOffline(current, accountId, true));
        }
        if (yield* FiberMap.has(retryTimers, accountId)) {
          return;
        }
        const failures = (failedTries.get(accountId) ?? 0) + 1;
        failedTries.set(accountId, failures);
        yield* FiberMap.run(
          retryTimers,
          accountId,
          Effect.sleep(sendRetryPause(failures)).pipe(
            Effect.andThen(Effect.forkIn(flushAccount(accountId, false), scope)),
          ),
          { onlyIfMissing: true },
        );
      });

    /** Resets the account's failed-try pause and stops its retry timer (`tryNow`). */
    const resetRetries = (accountId: string) =>
      Effect.gen(function* () {
        failedTries.delete(accountId);
        yield* FiberMap.remove(retryTimers, accountId);
      });

    /** Whether sending is paused in `key`'s workspace (`sendPauses.ts`). */
    const isPaused = (key: { readonly accountId: string; readonly workspaceId: string }) =>
      sendPauses.isPaused(key.accountId, key.workspaceId);

    /**
     * Stops the timer of the paused workspace's tries, without waiting for
     * it (this can run inside another service's change, or inside the try
     * the timer started).
     */
    const stopPauseTimer = (accountId: string, workspaceId: string) =>
      Effect.gen(function* () {
        const timer = yield* FiberMap.get(pauseTimers, pauseTimerKey(accountId, workspaceId));
        if (Option.isSome(timer)) {
          yield* Effect.forkIn(Fiber.interrupt(timer.value), scope);
        }
      });

    /**
     * Ends the pause of sending in `workspaceId` of the account, if it was
     * paused, and says whether it was. It only ends it: whoever calls starts
     * sending as they mean to. The state changes before the timer is
     * stopped, so nothing in between can find the pause still on.
     */
    const endPause = (accountId: string, workspaceId: string) =>
      Effect.gen(function* () {
        if (!sendPauses.end(accountId, workspaceId)) {
          return false;
        }
        yield* settleAndPublish;
        yield* stopPauseTimer(accountId, workspaceId);
        return true;
      });

    /**
     * Sets the timer of a paused workspace's next try, after a pause that
     * grows with each try in a row (`nextProbePause`). A timer already set
     * is left as it is, unless `replacing`: the timer's own try sets the
     * next while it is still finishing, so it replaces itself.
     */
    const schedulePausedProbe = (
      accountId: string,
      workspaceId: string,
      replacing: boolean,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        const key = pauseTimerKey(accountId, workspaceId);
        if (
          !sendPauses.isPaused(accountId, workspaceId) ||
          (!replacing && (yield* FiberMap.has(pauseTimers, key)))
        ) {
          return;
        }
        const pause = sendPauses.nextProbePause(accountId, workspaceId);
        yield* FiberMap.run(
          pauseTimers,
          key,
          Effect.sleep(pause).pipe(
            // The try runs apart, so stopping this timer never stops it.
            Effect.andThen(
              Effect.forkIn(
                Effect.andThen(
                  probePaused(accountId, workspaceId),
                  schedulePausedProbe(accountId, workspaceId, true),
                ),
                scope,
              ),
            ),
          ),
        );
      });

    /**
     * Sends in the workspace kept getting answers the app does not expect,
     * with none succeeding there meanwhile (see the top of `sendQueue.ts`):
     * sending pauses there, every message keeping its place and its waiting
     * state, and the window shows one notice. A timer then tries one message
     * now and then (`schedulePausedProbe`). Pausing a workspace already
     * paused changes nothing.
     */
    const pauseSending = (accountId: string, workspaceId: string) =>
      Effect.gen(function* () {
        if (!sendPauses.pause(accountId, workspaceId)) {
          return;
        }
        yield* settleAndPublish;
        yield* schedulePausedProbe(accountId, workspaceId, false);
      });

    /**
     * Ends the pauses where nothing waits any more (the person deleted the
     * waiting messages, say), so the view and the state agree. Runs on every
     * change of a queue.
     */
    const endEmptyPauses = Effect.gen(function* () {
      for (const [accountId, workspaceId] of sendPauses.pausedAll()) {
        const waiting = channelsWaitingIn(
          yield* cache.unsentMessages(accountId),
          accountId,
          workspaceId,
          new Set(savedNotShown.keys()),
        );
        if (waiting.length === 0) {
          yield* endPause(accountId, workspaceId);
        }
      }
    });

    /**
     * The account's file may hold unsent messages this run could not read
     * yet: one timer tries the account again (`flushAccount` reads the file
     * again) after a pause that grows with each try, counted apart from the
     * failed sends (`failedTries`), so this wait never lengthens the pause
     * after the next failed send. A timer already set is left as it is.
     */
    const waitForQueueRead = (accountId: string) =>
      Effect.gen(function* () {
        if (yield* FiberMap.has(unreadTimers, accountId)) {
          return;
        }
        const tries = (unreadTries.get(accountId) ?? 0) + 1;
        unreadTries.set(accountId, tries);
        yield* FiberMap.run(
          unreadTimers,
          accountId,
          Effect.sleep(sendRetryPause(tries)).pipe(
            Effect.andThen(Effect.forkIn(flushAccount(accountId, false), scope)),
          ),
          { onlyIfMissing: true },
        );
      });

    /** Clears the unread-queue backoff once the account's queue has been read. */
    const clearUnreadWait = (accountId: string) =>
      Effect.gen(function* () {
        unreadTries.delete(accountId);
        yield* FiberMap.remove(unreadTimers, accountId);
      });

    /**
     * Updates confirmed tokens, 401 doubts (`followRefusals`), and workspace
     * pause timers after `Accounts` changes, then flushes every `signed-in`
     * session (`accountsChanged`).
     */
    const reconcileAccounts = (
      listed: ReadonlyArray<{ readonly id: string }>,
      kept: ReadonlySet<string>,
      sessions: ReadonlyArray<SignedInSession>,
    ) =>
      Effect.gen(function* () {
        // An account `signed-in` with a token not seen so before was just
        // confirmed by `Accounts`' own check with the server: a success.
        for (const accountId of confirmedTokens.keys()) {
          if (!sessions.some((session) => session.accountId === accountId)) {
            confirmedTokens.delete(accountId);
          }
        }
        for (const session of sessions) {
          if (confirmedTokens.get(session.accountId) !== session.token) {
            confirmedTokens.set(session.accountId, session.token);
            yield* noteSuccess(session.accountId, session.token);
          }
        }
        const { refusedTokens } = yield* Ref.get(state);
        // Read and written with no `yield*` between, so no other fiber's
        // change to the doubts is lost.
        const followed = followRefusals(
          tokenDoubts,
          refusedTokens,
          new Set(sessions.map((session) => session.token)),
        );
        tokenDoubts = followed.doubts;
        for (const token of followed.confirmed) {
          yield* Ref.update(state, (current) => confirmToken(current, token));
        }
        if (followed.confirmed.length > 0) {
          // The channel on screen did not load with it meanwhile.
          yield* Effect.forkIn(checkForNewer, scope);
        }
        // Pauses of an account signed out or removed are forgotten, their
        // timers stopped; an account that cannot send now keeps its pauses but
        // stops their timers, set again once it can.
        for (const [accountId, workspaceId] of sendPauses.forgetAccountsExcept(kept)) {
          yield* stopPauseTimer(accountId, workspaceId);
        }
        for (const account of listed) {
          if (!sessions.some((session) => session.accountId === account.id)) {
            for (const workspaceId of sendPauses.pausedIn(account.id)) {
              sendPauses.clearChoice(account.id, workspaceId);
              yield* stopPauseTimer(account.id, workspaceId);
            }
          }
        }
        for (const session of sessions) {
          for (const workspaceId of sendPauses.pausedIn(session.accountId)) {
            yield* schedulePausedProbe(session.accountId, workspaceId, false);
          }
          yield* flushAccount(session.accountId, false);
        }
      });

    return {
      sendPauses,
      queueShownIn,
      hasSavedNotShown: (clientMessageId: string) => savedNotShown.has(clientMessageId),
      savedNotShownIds: () => new Set(savedNotShown.keys()),
      isTokenDoubted: (token: string) => tokenDoubts.doubted.has(token),
      isPaused,
      recentSuccessOf: (accountId: string, token: string) => {
        const success = successes.get(accountId);
        return success?.token === token ? success : undefined;
      },
      refuseOnSend: (token: string) => {
        const refusal = refusedOnSend(tokenDoubts, token);
        tokenDoubts = refusal.doubts;
        return refusal.doubted;
      },
      sendingSession,
      recordSaved,
      settleSavedSends,
      recordSavedAndDeleted,
      markReachable,
      noteSuccess,
      sendSucceeded,
      tellReachable,
      followReachable,
      serverAnswered,
      scheduleRetry,
      resetRetries,
      pauseSending,
      endPause,
      endEmptyPauses,
      waitForQueueRead,
      clearUnreadWait,
      reconcileAccounts,
    };
  });

export type MessagesSendControl = Effect.Success<ReturnType<typeof makeMessagesSendControl>>;
