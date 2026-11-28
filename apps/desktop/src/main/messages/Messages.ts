import {
  ChannelNotFound,
  formatCharacterCount,
  type Message,
  messageMaxLength,
  messagePageSize,
  type MessagesViewEncoded,
  NotSignedIn,
  WorkspaceNotFound,
} from "@zeke/shared";
import { safeLinkUrl } from "@zeke/shared/messageLinks";
import { Context, Effect, FiberMap, Layer, Ref, Result, Semaphore } from "effect";
import { Accounts, type SignedInSession, SystemBrowser } from "../accounts/Accounts.ts";
import {
  describeFailure,
  isCurrentSession as isCurrent,
  sessionNotices,
} from "../accounts/accountSessions.ts";
import { Cache } from "../cache/Cache.ts";
import type { UnsentMessage } from "../cache/unsentMessages.ts";
import { type ChannelKey, isSameChannel } from "../channelKey.ts";
import { Channels } from "../channels/Channels.ts";
import { type ChannelsCallFailure, ServerApi } from "../ServerApi.ts";
import {
  type CatchUpStep,
  catchUpPageSize,
  confirmUpToDate,
  finishCatchUp,
  finishNewestLoad,
  finishOlderLoad,
  finishSavedSend,
  finishSavedSendAfterLoad,
  followChannel,
  forgetChannel,
  forgetWorkspace,
  isOnScreen,
  keepLatestKnownOf,
  markOffline,
  markSending,
  type MessagesState,
  messagesForView,
  newestLoadedIn,
  newestLoadedSequence,
  newestPostsIn,
  noMessages,
  noteLatestSequence,
  noteLatestSequences,
  refuseToken,
  type StartedCatchUp,
  type StartedMessagesLoad,
  startCatchUp,
  startCheckForNewer,
  startOlderLoad,
} from "./messageLists.ts";
import {
  channelsWaiting,
  classifySendFailure,
  goneNotice,
  nextToSend,
  outboxStatusOf,
  queueFull,
  sendRetryPause,
  unsentCountsOf,
  unsentRowsFor,
  waitingIn,
} from "./outbox.ts";

/**
 * The messages of the channel on screen, as the window may know them. It
 * follows the channel on screen (`Channels.follow`; see `messageLists.ts`
 * for which token is used and which answers count), sends what the person
 * writes through the send queue the local cache keeps (see `outbox.ts` for
 * the rules), and opens the links in messages.
 *
 * The local cache sits behind `messageLists.ts`: a channel opens with the
 * newest page the cache holds, older pages come from the cache before the
 * server, and every message the server answers (pages, catch-ups, the
 * answer to a send) is saved to the cache as it arrives, where the same
 * rule of runs (`messageRuns.ts`) applies.
 *
 * Newer messages are looked for when the channel on screen changes, right
 * after a send, and when the window asks (`refresh`, which it does when it
 * gets focus). Between those, `Live` reports what the live connection says
 * about each channel (`channelAdvanced`), and after every reconnect each
 * workspace's latest sequences in one request (`catchUpWorkspace`); the
 * messages the channel on screen lacks are fetched with the `after` route
 * (see `messageLists.ts`), and the other channels are caught up when they
 * are opened. There is no timer.
 *
 * When the server answers that the person is not in the workspace or the
 * channel, `Channels` takes it away and its notice says so
 * (`Channels.workspaceGone`, `Channels.channelGone`), as for its own calls;
 * they take it out of the cache too.
 *
 * A message's text is never logged, here, in `ServerApi` or in the cache:
 * every log line is a fixed sentence, with at most a failure's name.
 */

/** Hears about every change, to pass it on to the window. */
export class MessagesListener extends Context.Service<
  MessagesListener,
  { changed(view: MessagesViewEncoded): Effect.Effect<void> }
>()("@zeke/desktop/MessagesListener") {}

/** What people read when sending or loading goes wrong. No ids, codes or jargon. */
export const notices = {
  ...sessionNotices,
  joinToPost: "Join this channel to post in it.",
  invalidText: `A message needs 1 to ${formatCharacterCount(messageMaxLength)} characters, and not only spaces.`,
  notDone: "Zeke could not do that. Try again.",
  linkNotOpened: "Zeke could not open that link.",
  queueFull:
    "Zeke is keeping as many unsent messages as it can. Wait for them to send, or delete some that were not sent.",
} as const;

/** The key of a channel in the sending loop's sets. */
const channelKeyText = (key: ChannelKey) => `${key.accountId} ${key.workspaceId} ${key.channelId}`;

/** How a channel's sending loop ended: nothing left, offline, or no session to send with. */
type DrainEnd = "done" | "offline" | "stopped";

const makeMessages = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const channels = yield* Channels;
  const cache = yield* Cache;
  const server = yield* ServerApi;
  const listener = yield* MessagesListener;
  const browser = yield* SystemBrowser;
  // Loads started by a change of channel run in the layer's scope.
  const scope = yield* Effect.scope;

  const state = yield* Ref.make<MessagesState>(noMessages);
  // Changes of channel run one at a time, so the last applies the newest
  // channel. Nothing that holds it calls another service's actions.
  const followLock = yield* Semaphore.make(1);

  // The sending loop's own bookkeeping, not in the view: the channels whose
  // loop runs, and each account's failed tries in a row, for the pause.
  const draining = new Set<string>();
  const failedTries = new Map<string, number>();
  // One timer per account that tries again after a failure (`outbox.ts`).
  const retryTimers = yield* FiberMap.make<string>();
  // The queue revision the window last heard of (`Cache.unsentRevision`).
  const publishedRevision = yield* Ref.make(-1);

  // The messages in the view are stored already encoded (see
  // `messageLists.ts`), so the view is built without encoding thousands of
  // messages again after every change.
  const view: Effect.Effect<MessagesViewEncoded> = Effect.gen(function* () {
    const current = yield* Ref.get(state);
    const unsent = yield* cache.allUnsent;
    const target = current.channel?.target;
    let channel: MessagesViewEncoded["channel"] = null;
    if (target !== undefined) {
      const queue = unsent.filter((entry) => entry.accountId === target.accountId);
      const authorName =
        (yield* accounts.view).accounts.find((account) => account.id === target.accountId)?.name ??
        "";
      // Offline: the last send got no answer, or the account could not be
      // confirmed with the server (not while its check is still out).
      const offline =
        current.offline.has(target.accountId) ||
        (target.token === undefined && !target.accountChecking);
      channel = messagesForView(
        current,
        unsentRowsFor(queue, target, current.sending, authorName),
        outboxStatusOf(queue, target, current.sending, offline),
      );
    }
    return {
      _tag: "MessagesView",
      channel,
      unsentCounts: unsentCountsOf(unsent),
      notice: current.notice,
    };
  });

  const publish = Effect.gen(function* () {
    yield* Ref.set(publishedRevision, yield* cache.unsentRevision);
    yield* listener.changed(yield* view);
  });

  /** Tells the window when a queue changed through another service since it last heard. */
  const publishIfQueueChanged = Effect.gen(function* () {
    if ((yield* cache.unsentRevision) !== (yield* Ref.get(publishedRevision))) {
      yield* publish;
    }
  });

  // Every change goes through these, which tell the window.
  const modifyState = <A>(modify: (current: MessagesState) => readonly [A, MessagesState]) =>
    Ref.modify(state, modify).pipe(Effect.tap(() => publish));
  const updateState = (update: (current: MessagesState) => MessagesState) =>
    modifyState((current) => [undefined, update(current)] as const);
  const setNotice = (notice: string | null) => updateState((current) => ({ ...current, notice }));

  /** Asks `Accounts`, the one place that drops a token, to check the accounts again. */
  const checkAccountsLater = Effect.forkIn(accounts.checkAccounts, scope).pipe(Effect.asVoid);

  const isCurrentSession = (session: SignedInSession) => isCurrent(accounts, session);

  /**
   * What a failed load of `key`, sent with `token`, says is out of date: a
   * workspace or channel that is gone for the person is taken away (its
   * unsent messages stay queued, and are marked not sent when their send
   * is refused), and a 401 asks for the accounts to be checked again.
   * Returns whether the failure was one of these.
   *
   * A workspace or channel is taken away only while `token` is still the
   * token the account holds, checked before anything changes: a refusal
   * sent before a new sign-in says nothing about the newer session.
   */
  const repairAfter = (key: ChannelKey, token: string, failure: ChannelsCallFailure) =>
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
   * was still the latest of its kind).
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
    load: StartedMessagesLoad,
    channelSavesBefore: number,
    failure: ChannelsCallFailure,
    finish: (current: MessagesState) => MessagesState,
  ) =>
    Effect.gen(function* () {
      yield* Effect.logWarning(`${what} failed: ${describeFailure(failure)}`);
      const wasLatest = yield* modifyState((current) => {
        const next = finish(current);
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

  /**
   * Loads the newest page with `load`, saves it in the cache, and records
   * the answer while it is still the latest. Returns whether the server
   * answered.
   *
   * Callers must run `catchUp` after it (as `runCheck` does): while this
   * load is out, `channelAdvanced` only notes the sequence it heard of, so
   * a notice that arrived meanwhile is caught up only then.
   */
  const loadNewest = (load: StartedMessagesLoad): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const channelSavesBefore = yield* cache.channelSaves(load.accountId, load.workspaceId);
      const answer = yield* server
        .listMessagesBefore(load.token, load.workspaceId, load.channelId, {
          limit: messagePageSize,
        })
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        yield* cache.saveMessages(load, answer.success.messages);
        yield* updateState((current) =>
          finishNewestLoad(current, load.load, { kind: "loaded", page: answer.success }),
        );
        yield* serverAnswered(load.accountId);
        return true;
      }
      yield* loadFailed("Loading messages", load, channelSavesBefore, answer.failure, (current) =>
        finishNewestLoad(current, load.load, { kind: "failed" }),
      );
      return false;
    });

  /**
   * Loads the page after `load.after`, saves it in the cache, and records
   * the answer while it is still the latest. Returns whether the server
   * answered.
   */
  const loadAfter = (load: StartedCatchUp): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const channelSavesBefore = yield* cache.channelSaves(load.accountId, load.workspaceId);
      const answer = yield* server
        .listMessagesAfter(load.token, load.workspaceId, load.channelId, {
          after: load.after,
          limit: catchUpPageSize,
        })
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        yield* cache.saveMessages(load, answer.success.messages);
        yield* updateState((current) =>
          finishCatchUp(current, load.load, { kind: "loaded", page: answer.success }),
        );
        yield* serverAnswered(load.accountId);
        return true;
      }
      yield* loadFailed(
        "Catching up messages",
        load,
        channelSavesBefore,
        answer.failure,
        (current) => finishCatchUp(current, load.load, { kind: "failed" }),
      );
      return false;
    });

  /** Runs one step of looking for newer messages. Returns whether the server answered. */
  const runStep = (step: CatchUpStep) =>
    step.kind === "newest" ? loadNewest(step) : loadAfter(step);

  /**
   * Catches the channel on screen up to the latest sequence it has heard
   * of, one load at a time (see `startCatchUp`), and waits for it. It
   * stops when nothing is missing, when another load is out (whoever runs
   * that one looks again after it), after a failure, and after a load that
   * brought nothing newer (a notice ahead of what the server shows), so a
   * server that keeps failing or disagreeing is not asked again and again:
   * the next notice, refresh or reconnect tries again.
   */
  const catchUp: Effect.Effect<void> = Effect.gen(function* () {
    let progressed = true;
    while (progressed) {
      const newestBefore = newestLoadedSequence(yield* Ref.get(state));
      const step = yield* modifyState(startCatchUp);
      if (step === undefined || !(yield* runStep(step))) {
        return;
      }
      progressed = newestLoadedSequence(yield* Ref.get(state)) > newestBefore;
    }
  });

  /**
   * Runs a step that looks for newer messages, then catches up with
   * anything it found missing, or the live connection reported meanwhile.
   */
  const runCheck = (step: CatchUpStep): Effect.Effect<void> =>
    runStep(step).pipe(Effect.flatMap((answered) => (answered ? catchUp : Effect.void)));

  /** Looks for newer messages in the channel on screen, and waits for the answer. */
  const checkForNewer = Effect.gen(function* () {
    const started = yield* modifyState(startCheckForNewer);
    if (started !== undefined) {
      yield* runCheck(started);
    }
  });

  const channelAdvanced = (key: ChannelKey, sequence: number) =>
    Effect.gen(function* () {
      // Not told to the window: the number is not in the view.
      yield* Ref.update(state, (current) => noteLatestSequence(current, key, sequence));
      yield* catchUp;
    });

  const catchUpWorkspace = (session: SignedInSession, workspaceId: string) =>
    Effect.gen(function* () {
      // Read before the request goes out: see `keepOnlyChannels` below.
      const channelSavesBefore = yield* cache.channelSaves(session.accountId, workspaceId);
      const answer = yield* server
        .listChannelSequences(session.token, workspaceId)
        .pipe(Effect.result);
      const onScreen = (yield* Ref.get(state)).channel?.target;
      const onScreenHere =
        onScreen !== undefined &&
        onScreen.accountId === session.accountId &&
        onScreen.workspaceId === workspaceId;
      if (Result.isFailure(answer)) {
        const failure = answer.failure;
        yield* Effect.logWarning(
          `Loading the channels' latest messages failed: ${describeFailure(failure)}`,
        );
        if (failure instanceof WorkspaceNotFound) {
          // Only for the session the answer speaks for, as below.
          if (yield* isCurrentSession(session)) {
            yield* updateState((current) =>
              forgetWorkspace(current, session.accountId, workspaceId),
            );
            yield* channels.workspaceGone(session, workspaceId);
          }
          return;
        }
        if (failure instanceof NotSignedIn) {
          yield* checkAccountsLater;
          return;
        }
        // As before there was this request: the channel on screen looks
        // for itself.
        if (onScreenHere) {
          yield* checkForNewer;
        }
        return;
      }
      // The live connection opened or passed a check, and the server
      // answered: whatever waits to be sent goes now.
      yield* connectionReturned(session.accountId);
      const sequences = answer.success.channels;
      // The answer lists every channel the person is in there, so a cached
      // channel it leaves out is gone for them: removed from a private
      // channel while another workspace was on screen, where no channel
      // list loads. Only for the session the answer speaks for, and the
      // cache gives way to a channel list saved since the request went out.
      if (yield* isCurrentSession(session)) {
        yield* cache.keepOnlyChannels(
          session.accountId,
          workspaceId,
          sequences.map((channel) => channel.channelId),
          channelSavesBefore,
        );
      }
      // Not told to the window: the numbers are not in the view.
      yield* Ref.update(state, (current) =>
        noteLatestSequences(current, session.accountId, workspaceId, sequences),
      );
      if (!onScreenHere) {
        return;
      }
      if (!sequences.some((channel) => channel.channelId === onScreen.channelId)) {
        // A channel the person only views is not in the answer.
        yield* checkForNewer;
        return;
      }
      yield* catchUp;
      const confirmed = yield* Ref.modify(state, (current) => {
        const next = confirmUpToDate(current, onScreen);
        return [next !== current, next] as const;
      });
      if (confirmed) {
        yield* publish;
      }
    });

  /**
   * Follows the channel on screen. `Channels` runs it inside each of its
   * changes, which are many, so it tells the window only when something
   * changed, and the load it starts runs in the background.
   */
  const channelChanged = Effect.gen(function* () {
    const onScreen = yield* channels.onScreen;
    // Only another channel opens from the cache; this runs under the lock,
    // so the state cannot change before `followChannel` reads it.
    const shown = (yield* Ref.get(state)).channel?.target;
    const cached =
      onScreen !== undefined && (shown === undefined || !isSameChannel(shown, onScreen))
        ? yield* cache.newestMessages(onScreen, messagePageSize)
        : [];
    const [started, changed] = yield* Ref.modify(state, (current) => {
      const [load, next] = followChannel(current, onScreen, cached);
      return [[load, next !== current] as const, next];
    });
    if (changed) {
      yield* publish;
    } else {
      // A channel or workspace the person left takes its unsent messages
      // with it (`Channels`, `Members`): the counts in the view change.
      yield* publishIfQueueChanged;
    }
    if (started !== undefined) {
      yield* Effect.forkIn(runCheck(started), scope);
    }
  }).pipe(Semaphore.withPermit(followLock));

  /**
   * Whether `key` is the channel on screen, which the window's actions
   * name: a click that lands after the channel changed does nothing to the
   * new one. Logs when it is not.
   */
  const onScreenOrLog = (key: ChannelKey, what: string) =>
    Effect.gen(function* () {
      if (isOnScreen(yield* Ref.get(state), key)) {
        return true;
      }
      yield* Effect.logWarning(
        `The window asked to ${what} in a channel that is not on screen; nothing was done.`,
      );
      return false;
    });

  // The window calls this whenever it gets focus, and for Try again, so it
  // shows no notice. `startCheckForNewer` does nothing when there is no
  // channel or no token. Every account's waiting messages try again now.
  const refresh = Effect.gen(function* () {
    for (const session of yield* accounts.signedInSessions) {
      yield* tryNow(session.accountId);
    }
    yield* checkForNewer;
  });

  const loadOlder = (accountId: string, workspaceId: string, channelId: string) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (!(yield* onScreenOrLog(key, "load older messages"))) {
        return;
      }
      const started = yield* modifyState(startOlderLoad);
      if (started === undefined) {
        return;
      }
      // The cache first: its messages are one run, so they continue the
      // list exactly when the newest of them is the one just before.
      const cached = yield* cache.messagesBefore(started, started.before, messagePageSize);
      const firstCached = cached[0]?.sequence;
      if (firstCached !== undefined && cached.at(-1)?.sequence === started.before - 1) {
        yield* updateState((current) =>
          finishOlderLoad(current, started.load, {
            kind: "cached",
            messages: cached,
            // Sequences start at 1 with no gaps.
            hasOlder: firstCached > 1,
          }),
        );
        return;
      }
      const { token } = started;
      if (token === undefined) {
        // Without a token the server cannot be asked: as when it cannot be reached.
        yield* updateState((current) => finishOlderLoad(current, started.load, { kind: "failed" }));
        return;
      }
      const channelSavesBefore = yield* cache.channelSaves(started.accountId, workspaceId);
      const answer = yield* server
        .listMessagesBefore(token, workspaceId, channelId, {
          before: started.before,
          limit: messagePageSize,
        })
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        yield* cache.saveMessages(started, answer.success.messages);
        yield* updateState((current) =>
          finishOlderLoad(current, started.load, { kind: "loaded", page: answer.success }),
        );
        return;
      }
      yield* loadFailed(
        "Loading older messages",
        { ...started, token },
        channelSavesBefore,
        answer.failure,
        (current) => finishOlderLoad(current, started.load, { kind: "failed" }),
      );
    });

  /**
   * The account's session to send with: only while it is `signed-in`, and
   * not with a token the server answered 401 for (`refusedToken`) unless
   * the person asked (`byPerson`: a send, Retry, the window's focus), so a
   * server that disagrees with itself is not asked again and again.
   */
  const sendingSession = (accountId: string, byPerson: boolean) =>
    Effect.gen(function* () {
      const session = (yield* accounts.signedInSessions).find(
        (candidate) => candidate.accountId === accountId,
      );
      if (session === undefined) {
        return undefined;
      }
      if (!byPerson && session.token === (yield* Ref.get(state)).refusedToken) {
        return undefined;
      }
      return session;
    });

  /**
   * Records the server's answer to the send of `entry` with `token`: the
   * message saved. It leaves the queue in the same step that adds it to
   * the list (`Cache.saveSentMessage`, then `addMessages` through
   * `finishSavedSend`), so the window never sees it twice.
   */
  const recordSaved = (key: ChannelKey, entry: UnsentMessage, token: string, message: Message) =>
    Effect.gen(function* () {
      const saved = { ...key, token, clientMessageId: entry.clientMessageId, message };
      // Not told to the window until the queue gave the message up too.
      const step = yield* Ref.modify(state, (current) => {
        const [next, updated] = finishSavedSend(current, saved);
        return [
          next,
          next.kind === "shown" ? markSending(updated, entry.clientMessageId, false) : updated,
        ] as const;
      });
      if (step.kind === "shown") {
        // The message alone, saved with `saveSentMessage`: when others
        // posted since the cached history (the person may have switched
        // channels before this answer came), it is left out rather than
        // replacing that history, and catching up brings it later.
        yield* cache.saveSentMessage(key, message);
        yield* publish;
        if (step.reload !== undefined) {
          yield* Effect.forkIn(runCheck({ kind: "newest", ...step.reload }), scope);
        }
        return;
      }
      // Others posted since the last load, so the message alone would
      // replace the list: the newest page, which holds it, loads first.
      // Meanwhile the message stays queued, shown as being sent. The page
      // takes it out of the queue as it is saved (`Cache.saveMessages`),
      // and `saveSentMessage` does, whatever the page brought.
      yield* publish;
      yield* loadNewest(step.load);
      yield* cache.saveSentMessage(key, message);
      yield* updateState((current) =>
        markSending(
          finishSavedSendAfterLoad(current, saved, step.load.load),
          entry.clientMessageId,
          false,
        ),
      );
      yield* catchUp;
    });

  /**
   * The server answered a call of the account, so it is reachable: when the
   * account counted as offline for sending, it no longer does, the timer
   * stops, and every waiting message goes now.
   */
  const serverAnswered = (accountId: string) =>
    Effect.gen(function* () {
      const wasOffline = yield* Ref.modify(state, (current) => [
        current.offline.has(accountId),
        markOffline(current, accountId, false),
      ]);
      if (!wasOffline) {
        return;
      }
      failedTries.delete(accountId);
      yield* FiberMap.remove(retryTimers, accountId);
      yield* publish;
      yield* flushAccount(accountId, false);
    });

  /**
   * A send of the account got no usable answer: it counts as offline, and
   * one timer tries again after a pause that grows with each failed try in
   * a row (`sendRetryPause`). A timer already set is left as it is, so
   * channels failing together count as one try. The timer only starts a
   * flush, in its own fiber: stopping the timer never stops a send.
   */
  const scheduleRetry = (accountId: string) =>
    Effect.gen(function* () {
      yield* updateState((current) => markOffline(current, accountId, true));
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

  /**
   * Marks `entry` and every other waiting message of its channel, or of its
   * whole workspace, not sent: the server said that is gone for the person,
   * so sending them would only be refused too. Then takes the channel or
   * workspace away as a load would, and the notice says how many were kept.
   */
  const refuseAllIn = (
    key: ChannelKey,
    entry: UnsentMessage,
    gone: "channel" | "workspace",
    session: SignedInSession,
  ) =>
    Effect.gen(function* () {
      const queue = yield* cache.unsentMessages(key.accountId);
      const others = waitingIn(
        queue,
        key.workspaceId,
        gone === "channel" ? key.channelId : undefined,
      ).filter((candidate) => candidate.clientMessageId !== entry.clientMessageId);
      for (const other of [entry, ...others]) {
        yield* cache.setUnsentStatus(key.accountId, other.clientMessageId, "not-sent", "gone");
      }
      const count = others.length + 1;
      yield* updateState((current) => ({
        ...(gone === "channel"
          ? forgetChannel(current, key)
          : forgetWorkspace(current, key.accountId, key.workspaceId)),
        notice: goneNotice(count, gone),
      }));
      yield* gone === "channel"
        ? channels.channelGone(session, key.workspaceId, key.channelId)
        : channels.workspaceGone(session, key.workspaceId);
    });

  /**
   * Sends one queued message with `session` and records the answer. Returns
   * `answered` when the server answered (saved or refused: the channel's
   * next message may go), `offline` when it could not be reached, and
   * `stopped` when the session cannot send (401).
   */
  const sendOne = (key: ChannelKey, entry: UnsentMessage, session: SignedInSession) =>
    Effect.gen(function* () {
      yield* updateState((current) => markSending(current, entry.clientMessageId, true));
      const answer = yield* server
        .sendMessage(session.token, key.workspaceId, key.channelId, {
          clientMessageId: entry.clientMessageId,
          text: entry.text,
        })
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        yield* recordSaved(key, entry, session.token, answer.success.message);
        yield* serverAnswered(key.accountId);
        return "answered" as const;
      }
      const failure = answer.failure;
      yield* Effect.logWarning(`Sending a message failed: ${describeFailure(failure)}`);
      const outcome = classifySendFailure(failure);
      if (outcome.kind === "keep-waiting") {
        yield* updateState((current) => markSending(current, entry.clientMessageId, false));
        yield* scheduleRetry(key.accountId);
        return "offline" as const;
      }
      if (outcome.kind === "sign-in") {
        // `Accounts` decides what the 401 means; the message waits for it.
        yield* updateState((current) =>
          refuseToken(markSending(current, entry.clientMessageId, false), session.token),
        );
        yield* checkAccountsLater;
        return "stopped" as const;
      }
      if (outcome.gone !== undefined && !(yield* isCurrentSession(session))) {
        // Sent with a token the account no longer holds (a new sign-in
        // meanwhile): it says nothing about the newer session, which sends
        // the message again.
        yield* updateState((current) => markSending(current, entry.clientMessageId, false));
        return "answered" as const;
      }
      if (outcome.gone !== undefined) {
        yield* refuseAllIn(key, entry, outcome.gone, session);
      } else {
        yield* cache.setUnsentStatus(
          key.accountId,
          entry.clientMessageId,
          "not-sent",
          outcome.problem,
        );
      }
      yield* updateState((current) => markSending(current, entry.clientMessageId, false));
      if (outcome.problem === "not-in-channel") {
        // The person is not in the channel (any more): the channels view
        // learns it, and the window offers Join.
        yield* channels.refresh;
      }
      yield* serverAnswered(key.accountId);
      return "answered" as const;
    });

  /**
   * Sends the channel's waiting messages, one at a time in the order
   * written, until none is left, the server cannot be reached, or the
   * account cannot send. Each turn reads the queue again, so a message
   * written meanwhile, or sent again with Retry, takes its turn.
   */
  const drainChannel = (key: ChannelKey, byPerson: boolean): Effect.Effect<DrainEnd> =>
    Effect.gen(function* () {
      while (true) {
        const session = yield* sendingSession(key.accountId, byPerson);
        if (session === undefined) {
          return "stopped";
        }
        const queue = yield* cache.unsentMessages(key.accountId);
        const next = nextToSend(queue, key, (yield* Ref.get(state)).sending);
        if (next === undefined) {
          return "done";
        }
        const end = yield* sendOne(key, next, session);
        if (end !== "answered") {
          return end;
        }
      }
    });

  /**
   * Starts sending the account's waiting messages: a loop per channel with
   * one waiting (`drainChannel`), unless one runs already. While the
   * account is offline, only one channel tries (a probe), and only when no
   * loop runs: its answer sends the rest (`serverAnswered`). It does not
   * wait for the server.
   */
  const flushAccount = (accountId: string, byPerson: boolean): Effect.Effect<void> =>
    Effect.gen(function* () {
      const queue = yield* cache.unsentMessages(accountId);
      const waiting = channelsWaiting(queue).filter((key) => !draining.has(channelKeyText(key)));
      if (waiting.length === 0 || (yield* sendingSession(accountId, byPerson)) === undefined) {
        return;
      }
      const offline = (yield* Ref.get(state)).offline.has(accountId);
      const anyRunning = [...draining].some((key) => key.startsWith(`${accountId} `));
      const toStart = offline ? (anyRunning ? [] : waiting.slice(0, 1)) : waiting;
      for (const key of toStart) {
        // Marked and started in one step that cannot be interrupted, so a
        // channel is never left marked with no loop to clear it.
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            draining.add(channelKeyText(key));
            yield* Effect.forkIn(runDrain(key, byPerson), scope);
          }),
        );
      }
    });

  /**
   * One channel's loop, then: when it ended with nothing left, a message
   * written just as it ended (after its last look at the queue) is not left
   * behind; when the server could not be reached, the timer tries again.
   */
  const runDrain = (key: ChannelKey, byPerson: boolean) =>
    drainChannel(key, byPerson).pipe(
      Effect.ensuring(Effect.sync(() => draining.delete(channelKeyText(key)))),
      Effect.flatMap((end) =>
        end === "done"
          ? Effect.gen(function* () {
              const queue = yield* cache.unsentMessages(key.accountId);
              if (nextToSend(queue, key, (yield* Ref.get(state)).sending) !== undefined) {
                yield* flushAccount(key.accountId, byPerson);
              }
            })
          : Effect.void,
      ),
    );

  /**
   * Tries the account's waiting messages now, as the person asked (a send,
   * Retry, the window's focus): the pause starts again from the shortest.
   */
  const tryNow = (accountId: string) =>
    Effect.gen(function* () {
      failedTries.delete(accountId);
      yield* FiberMap.remove(retryTimers, accountId);
      yield* flushAccount(accountId, true);
    });

  /**
   * The connection to the server is back for the account (a load or the
   * live connection got an answer): no longer offline, and every waiting
   * message goes.
   */
  const connectionReturned = (accountId: string) =>
    Effect.gen(function* () {
      yield* serverAnswered(accountId);
      yield* flushAccount(accountId, false);
    });

  /**
   * The queued message `clientMessageId` of `key`, if the window may act
   * on it: it must be in the channel on screen. Logs when it is not.
   */
  const queuedOnScreen = (key: ChannelKey, clientMessageId: string, what: string) =>
    Effect.gen(function* () {
      if (!(yield* onScreenOrLog(key, what))) {
        return undefined;
      }
      const entry = (yield* cache.unsentMessages(key.accountId)).find(
        (candidate) =>
          candidate.clientMessageId === clientMessageId && isSameChannel(candidate, key),
      );
      if (entry === undefined) {
        // Usually it was saved, or deleted, just before the click arrived.
        yield* Effect.logInfo(
          `The window asked to ${what}, but no such message is queued in that channel; nothing was done.`,
        );
      }
      return entry;
    });

  const send = (accountId: string, workspaceId: string, channelId: string, text: string) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      if (!(yield* onScreenOrLog(key, "send a message"))) {
        return;
      }
      if (queueFull(yield* cache.unsentMessages(accountId), key) !== undefined) {
        // The text box stops at the caps itself; this is the backstop.
        yield* Effect.logWarning(
          "The window sent a message past the queue's cap; nothing was done.",
        );
        yield* setNotice(notices.queueFull);
        return;
      }
      // The main process makes the id, never the window: it is what keeps a
      // message from being saved twice, however often it is sent.
      const clientMessageId = yield* Effect.sync(() => crypto.randomUUID());
      yield* cache.queueUnsent({ ...key, clientMessageId, text, status: "waiting", problem: null });
      yield* publish;
      yield* flushAccount(accountId, true);
    });

  const retryUnsent = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    clientMessageId: string,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      const entry = yield* queuedOnScreen(key, clientMessageId, "send a message again");
      if (entry === undefined || entry.status !== "not-sent") {
        return;
      }
      // The same message with the same id: the server saves it at most once.
      yield* cache.setUnsentStatus(accountId, clientMessageId, "waiting", null);
      yield* publish;
      yield* tryNow(accountId);
    });

  const deleteUnsent = (
    accountId: string,
    workspaceId: string,
    channelId: string,
    clientMessageId: string,
  ) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      const key = { accountId, workspaceId, channelId };
      const entry = yield* queuedOnScreen(key, clientMessageId, "delete an unsent message");
      // Only a message the server refused: one waiting may be on its way.
      if (entry === undefined || entry.status !== "not-sent") {
        return;
      }
      yield* cache.deleteUnsent(accountId, [clientMessageId]);
      yield* publish;
    });

  const openLink = (url: string) =>
    Effect.gen(function* () {
      yield* setNotice(null);
      // The window drew the link only if the rule allowed it, but the window
      // is not trusted, so the rule is asked again here.
      const safeUrl = safeLinkUrl(url);
      if (safeUrl === undefined) {
        yield* Effect.logWarning(
          "The window asked to open a link that is not allowed; nothing was opened.",
        );
        return;
      }
      const opened = yield* browser.open(safeUrl).pipe(Effect.result);
      if (Result.isFailure(opened)) {
        yield* Effect.logWarning("Opening a link in the browser failed.");
        yield* setNotice(notices.linkNotOpened);
      }
    });

  /**
   * Follows the accounts: what is noted about an account that is gone or
   * signed out (each channel's latest sequence) is forgotten, so it does
   * not grow with every account that ever signed in this run. Each account
   * that is not signed out has its queue read (the cache reads it from the
   * file once), and each `signed-in` one sends what waits: an account
   * confirmed again is a connection back. It runs inside the accounts'
   * change, so it only starts the sending. The window hears of it when a
   * queue changed (an account forgotten takes its queue with it).
   */
  const accountsChanged = Effect.gen(function* () {
    const { accounts: listed } = yield* accounts.view;
    const kept = new Set(
      listed.filter((account) => account.status !== "signed-out").map((account) => account.id),
    );
    yield* Ref.update(state, (current) => keepLatestKnownOf(current, kept));
    for (const accountId of kept) {
      yield* cache.unsentMessages(accountId);
    }
    for (const session of yield* accounts.signedInSessions) {
      yield* flushAccount(session.accountId, false);
    }
    yield* publishIfQueueChanged;
  });

  // Follow every change of the channel on screen from now on, starting with the current one.
  yield* channels.follow(channelChanged);
  yield* channelChanged;
  yield* accounts.follow(accountsChanged);
  // The queues saved by an earlier run, and what can be sent at once.
  yield* accountsChanged;

  return Messages.of({
    view,
    refresh,
    channelAdvanced,
    catchUpWorkspace,
    newestLoadedIn: (key) =>
      Ref.get(state).pipe(Effect.map((current) => newestLoadedIn(current, key))),
    newestPostsIn: (key) =>
      Ref.get(state).pipe(Effect.map((current) => newestPostsIn(current, key))),
    loadOlder,
    send,
    retryUnsent,
    deleteUnsent,
    openLink,
  });
});

export class Messages extends Context.Service<
  Messages,
  {
    /** The view as it crosses IPC: the messages are stored already encoded. */
    readonly view: Effect.Effect<MessagesViewEncoded>;
    /**
     * Looks for messages newer than the newest loaded in the channel on
     * screen, and tries every account's waiting messages again now. It
     * shows no notice, since the window calls it whenever it gets focus.
     */
    readonly refresh: Effect.Effect<void>;
    /**
     * The live connection says channel `key` has a new message: its latest
     * sequence is at least `sequence`. The number is kept for any channel,
     * so one opened later knows how far behind it is. When `key` is the
     * channel on screen and that is past the newest loaded message, what is
     * missing is fetched, and this waits for it; when a load is out
     * already, it only notes the number, which that load's caller then
     * catches up to. A number already reached does nothing.
     */
    channelAdvanced(key: ChannelKey, sequence: number): Effect.Effect<void>;
    /**
     * A live connection to `workspaceId` with `session` opened, or passed a
     * check: once the server answers, the account's waiting messages go;
     * and it asks the server, in one request, the latest sequence of every
     * channel the person is in there, notes each, and catches up the
     * channel on screen if it is one of them and behind; any other channel
     * catches up when it is opened. A channel on screen that is not in the
     * answer (one only viewed) looks for newer messages itself.
     */
    catchUpWorkspace(session: SignedInSession, workspaceId: string): Effect.Effect<void>;
    /**
     * The newest loaded message's sequence in `key` (0 when none is
     * loaded), or `undefined` when `key` is not the channel on screen.
     * For `Live`, which marks where someone's typing started.
     */
    newestLoadedIn(key: ChannelKey): Effect.Effect<number | undefined>;
    /**
     * The sequence of each author's newest loaded message in `key`, by
     * user id, or `undefined` when `key` is not the channel on screen. For
     * `Live`, which ends the typing of someone whose message landed.
     */
    newestPostsIn(key: ChannelKey): Effect.Effect<ReadonlyMap<string, number> | undefined>;
    /** Loads the page before the first loaded message, if there are older ones. */
    loadOlder(accountId: string, workspaceId: string, channelId: string): Effect.Effect<void>;
    /**
     * Puts `text` at the end of the send queue as a new message of the
     * channel on screen, with a new `clientMessageId` the main process
     * makes, and starts sending it; it does not wait for the server. Does
     * nothing past the queue's caps (`outbox.ts`), with a notice.
     */
    send(
      accountId: string,
      workspaceId: string,
      channelId: string,
      text: string,
    ): Effect.Effect<void>;
    /**
     * Retry: sends the not-sent message `clientMessageId` of the channel on
     * screen again, with its own text and id, so it is saved at most once.
     * Does nothing for a message that is not queued there, or not refused.
     */
    retryUnsent(
      accountId: string,
      workspaceId: string,
      channelId: string,
      clientMessageId: string,
    ): Effect.Effect<void>;
    /**
     * Delete: takes the not-sent message `clientMessageId` of the channel on
     * screen out of the queue for good. Does nothing for a message that is
     * not queued there, or not refused (one waiting may be on its way).
     */
    deleteUnsent(
      accountId: string,
      workspaceId: string,
      channelId: string,
      clientMessageId: string,
    ): Effect.Effect<void>;
    /** Opens a link from a message in the system browser, if `safeLinkUrl` allows it. */
    openLink(url: string): Effect.Effect<void>;
  }
>()("@zeke/desktop/Messages") {
  static readonly layer = Layer.effect(Messages, makeMessages);
}
