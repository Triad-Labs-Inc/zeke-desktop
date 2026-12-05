import {
  type ChannelSequences,
  messageChangesMaxLimit,
  messagePageSize,
  NotSignedIn,
  WorkspaceNotFound,
} from "@zeke/shared";
import { Effect, FiberMap, Random, Ref, Result, type Scope } from "effect";
import type { SignedInSession } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { Cache } from "../cache/Cache.ts";
import {
  beforePageStretch,
  feedPageStretch,
  newestPageStretch,
  type Position,
} from "../cache/messageRuns.ts";
import { type ChannelKey, channelKeyText } from "../channelKey.ts";
import type { Channels } from "../channels/Channels.ts";
import type { ServerApi } from "../ServerApi.ts";
import {
  cachedPassDelayMillis,
  type ChangeCatchUpStep,
  finishChangeCatchUp,
  pageBelowRun,
  reachedBy,
  reactionReadDelayMillis,
  type StartedChangeLoad,
  startChangeCatchUp,
} from "./changeCatchUp.ts";
import {
  forgetWorkspace,
  raiseLatestChange,
  raiseLatestKnown,
  settleLatestKnownOfWorkspace,
} from "./latestKnown.ts";
import type { makeLoadFailures } from "./loadFailures.ts";
import { makeMessagesCachedChanges } from "./messagesCachedChanges.ts";
import {
  type CatchUpStep,
  catchUpPageSize,
  confirmUpToDate,
  finishCatchUp,
  finishNewestLoad,
  finishOlderLoad,
  knownThrough,
  type StartedCatchUp,
  type StartedMessagesLoad,
  startCatchUp,
  startCheckForNewer,
  startOlderLoad,
  withSummariesFrom,
} from "./messageLists.ts";
import { droppedSequencesOf, isOnScreen, type MessagesState } from "./messagesState.ts";
import type { makeThreadLoads } from "./threadLoads.ts";

/**
 * What a step of catching up the changes did: `more` when more follow,
 * `more-below` when more follow but every row of the page was the Slack
 * history copy's, below the run on screen (`pageBelowRun`), which does not count toward
 * `maxChangeCatchUpPages`.
 */
type ChangeStepResult = "failed" | "answered" | "more" | "more-below";

/**
 * What a step of looking for newer messages got: no answer, an answer, or
 * a page after the run that said more follow, which counts toward
 * `maxCatchUpPages`.
 */
type CatchUpStepResult = "failed" | "answered" | "more";

/**
 * Channel loading and catch-up for `Messages`: newest and older pages,
 * catch-up of newer messages and of changes on screen, workspace catch-up
 * after reconnect, and background passes of cached channels' changes. Built
 * inside `Messages` over its state.
 */
export const makeMessagesCatchUp = (deps: {
  readonly state: Ref.Ref<MessagesState>;
  readonly modifyState: <A>(
    modify: (current: MessagesState) => readonly [A, MessagesState],
  ) => Effect.Effect<A>;
  readonly updateState: (update: (current: MessagesState) => MessagesState) => Effect.Effect<void>;
  readonly setNotice: (notice: string | null) => Effect.Effect<void>;
  readonly settleAndPublish: Effect.Effect<void>;
  readonly cache: Cache["Service"];
  readonly server: ServerApi["Service"];
  readonly channels: Channels["Service"];
  readonly scope: Scope.Scope;
  readonly coalesced: (name: string, work: Effect.Effect<void>) => Effect.Effect<void>;
  readonly isCurrentSession: (session: SignedInSession) => Effect.Effect<boolean>;
  readonly checkAccountsLater: Effect.Effect<void>;
  readonly loadFailed: ReturnType<typeof makeLoadFailures>["loadFailed"];
  readonly repairAfter: ReturnType<typeof makeLoadFailures>["repairAfter"];
  readonly onScreenOrLog: (key: ChannelKey, what: string) => Effect.Effect<boolean>;
  readonly threads: {
    readonly start: ReturnType<typeof makeThreadLoads>["start"];
    readonly retry: ReturnType<typeof makeThreadLoads>["retry"];
  };
  readonly sendingSession: (
    accountId: string,
    byPerson: boolean,
  ) => Effect.Effect<SignedInSession | undefined>;
  readonly settleSavedSends: Effect.Effect<void>;
  readonly noteSuccess: (accountId: string, token: string) => Effect.Effect<void>;
  readonly serverAnswered: (accountId: string) => Effect.Effect<void>;
  readonly connectionReturned: (accountId: string) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const {
      state,
      modifyState,
      updateState,
      setNotice,
      settleAndPublish,
      cache,
      server,
      channels,
      scope,
      coalesced,
      isCurrentSession,
      checkAccountsLater,
      loadFailed,
      repairAfter,
      onScreenOrLog,
      threads,
      sendingSession,
      settleSavedSends,
      noteSuccess,
      serverAnswered,
      connectionReturned,
    } = deps;

    // One timer per channel for the read a reaction's notice asks for, by
    // `channelKeyText`; notices meanwhile join it (`messagesChanged`).
    const reactionReadTimers = yield* FiberMap.make<string>();

    const { stopCachedPasses, catchUpCachedChanges, catchUpCachedChangesAfter } =
      yield* makeMessagesCachedChanges({
        state,
        cache,
        server,
        scope,
        coalesced,
        loadFailed,
        repairAfter,
        sendingSession,
        noteSuccess,
      });

    /**
     * Loads the newest page with `load`, saves it in the cache, and records
     * the answer while it is still the latest. Returns whether the server
     * answered.
     *
     * Callers must run `catchUp` after it (as `runCheck` does): while this
     * load is out, `channelAdvanced` only notes the position it heard of, so
     * a notice that arrived meanwhile is caught up only then.
     */
    const loadNewest = (load: StartedMessagesLoad): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const channelSavesBefore = yield* cache.channelSaves(load.accountId, load.workspaceId);
        const answer = yield* server
          .listMessagesByPosition(load.token, load.workspaceId, load.channelId, {
            limit: messagePageSize,
          })
          .pipe(Effect.result);
        if (Result.isSuccess(answer)) {
          yield* cache.saveMessages(load, newestPageStretch(answer.success, load.fresh === true));
          yield* threads.start(
            yield* modifyState((current) =>
              finishNewestLoad(current, load.load, {
                kind: "loaded",
                page: answer.success,
                fresh: load.fresh,
              }),
            ),
          );
          yield* noteSuccess(load.accountId, load.token);
          yield* serverAnswered(load.accountId);
          return true;
        }
        yield* loadFailed("Loading messages", load, channelSavesBefore, answer.failure, (current) =>
          finishNewestLoad(current, load.load, { kind: "failed" }),
        );
        return false;
      });

    /**
     * Loads the page after position `load.after`, saves it in the cache, and
     * records the answer while it is still the latest. Returns whether the
     * server answered, and if so whether it said more follow.
     */
    const loadAfter = (load: StartedCatchUp): Effect.Effect<CatchUpStepResult> =>
      Effect.gen(function* () {
        const channelSavesBefore = yield* cache.channelSaves(load.accountId, load.workspaceId);
        const answer = yield* server
          .listMessagesByPosition(load.token, load.workspaceId, load.channelId, {
            afterPosition: load.after,
            limit: catchUpPageSize,
          })
          .pipe(Effect.result);
        if (Result.isSuccess(answer)) {
          yield* cache.saveMessages(load, feedPageStretch(answer.success, load.after));
          yield* threads.start(
            yield* modifyState((current) =>
              finishCatchUp(current, load, { kind: "loaded", page: answer.success }),
            ),
          );
          yield* noteSuccess(load.accountId, load.token);
          yield* serverAnswered(load.accountId);
          return answer.success.hasMore ? "more" : "answered";
        }
        yield* loadFailed(
          "Catching up messages",
          load,
          channelSavesBefore,
          answer.failure,
          (current) => finishCatchUp(current, load, { kind: "failed" }),
        );
        return "failed";
      });

    /**
     * Runs one step of looking for newer messages: whether the server
     * answered, and for a page after the run whether it said more follow
     * (the pages in a row that do count toward `maxCatchUpPages`). After it,
     * the saved sends it brought the run to leave the queue
     * (`settleSavedSends`); after a failure they wait for the next load.
     */
    const runStep = (step: CatchUpStep): Effect.Effect<CatchUpStepResult> =>
      (step.kind === "newest"
        ? loadNewest(step).pipe(Effect.map((answered) => (answered ? "answered" : "failed")))
        : loadAfter(step)
      ).pipe(Effect.tap(() => settleSavedSends));

    /**
     * Loads the changes of the channel on screen after `load.from` (see
     * `changeCatchUp.ts`), saves them in the cache, and records the answer
     * while it is still the latest. Returns whether the server answered,
     * and if so whether it said more changes follow.
     */
    const loadChanges = (load: StartedChangeLoad): Effect.Effect<ChangeStepResult> =>
      Effect.gen(function* () {
        const channelSavesBefore = yield* cache.channelSaves(load.accountId, load.workspaceId);
        const answer = yield* server
          .listMessagesChangedAfter(load.token, load.workspaceId, load.channelId, {
            changedAfter: load.from,
            limit: messageChangesMaxLimit,
            positions: true,
          })
          .pipe(Effect.result);
        if (Result.isSuccess(answer)) {
          const below = pageBelowRun(
            (yield* Ref.get(state)).channel?.run,
            load.channelId,
            answer.success.messages,
          );
          // What the pages before found deleted counts in the cache too: a
          // page can end between a deleted reply and its parent's copy.
          yield* cache.saveChanges(
            load,
            answer.success.messages,
            { from: load.from, reached: reachedBy(answer.success) },
            droppedSequencesOf(yield* Ref.get(state), load),
          );
          yield* updateState((current) =>
            finishChangeCatchUp(current, load, { kind: "loaded", answer: answer.success }),
          );
          yield* noteSuccess(load.accountId, load.token);
          yield* serverAnswered(load.accountId);
          return answer.success.hasMore ? (below ? "more-below" : "more") : "answered";
        }
        yield* loadFailed(
          "Catching up changes to messages",
          load,
          channelSavesBefore,
          answer.failure,
          (current) => [undefined, finishChangeCatchUp(current, load, { kind: "failed" })] as const,
        );
        return "failed";
      });

    /**
     * Catches the channel on screen up to the largest position it has heard
     * of, one load at a time (see `startCatchUp`), and waits for it. It
     * stops when nothing is missing, when another load is out (whoever runs
     * that one looks again after it), after a failure, and after a load that
     * took the run no further (a notice ahead of what the server shows), so a
     * server that keeps failing or disagreeing is not asked again and again:
     * the next notice, refresh or reconnect tries again. It counts the pages
     * in a row that said more follow, from `pagesBefore` (the look that
     * started it, `runCheck`), so the sixth such step is the newest page in
     * place of paging on (`maxCatchUpPages`). Returns whether it ended
     * without a failure.
     */
    const catchUpMessagesFrom = (pagesBefore: number): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        let progressed = true;
        let pagesWithMore = pagesBefore;
        while (progressed) {
          const knownBefore = knownThrough(yield* Ref.get(state));
          const step = yield* modifyState((current) => startCatchUp(current, pagesWithMore));
          if (step === undefined) {
            return true;
          }
          const result = yield* runStep(step);
          if (result === "failed") {
            return false;
          }
          pagesWithMore = result === "more" ? pagesWithMore + 1 : 0;
          progressed = knownThrough(yield* Ref.get(state)) > knownBefore;
        }
        return true;
      });

    /** {@link catchUpMessagesFrom} with no page before it. */
    const catchUpMessages = catchUpMessagesFrom(0);

    /**
     * Runs one step of catching up the changes (`loadChanges`' answer). The
     * newest page in place of the run is caught up after it (`loadNewest`
     * says why). After either, the saved sends the list now shows leave the
     * queue (`settleSavedSends`): a page of changes can bring a reply into
     * the open thread.
     */
    const runChangeStep = (step: ChangeCatchUpStep): Effect.Effect<ChangeStepResult> =>
      step.kind === "newest"
        ? loadNewest(step).pipe(
            Effect.tap(() => settleSavedSends),
            Effect.flatMap((answered) => (answered ? catchUpMessages : Effect.succeed(false))),
            Effect.map((answered): ChangeStepResult => (answered ? "answered" : "failed")),
          )
        : loadChanges(step).pipe(Effect.tap(() => settleSavedSends));

    /**
     * Catches the changes of the channel on screen up to the latest change
     * heard of, one load at a time (see `changeCatchUp.ts`), and waits for
     * it. It stops as `catchUpMessages` does: nothing missing, a load out, a
     * failure, or a load that took what is known no further. It counts the
     * pages in a row that said more follow, so the sixth such step is the
     * newest page in place of the run (`maxChangeCatchUpPages`); a page of
     * the Slack history copy's rows all below the run does not count,
     * nor break the row: it only says older messages exist.
     */
    const catchUpChanges: Effect.Effect<void> = Effect.gen(function* () {
      let progressed = true;
      let pagesWithMore = 0;
      while (progressed) {
        const knownBefore = (yield* Ref.get(state)).channel?.changesKnown;
        // Not told to the window: the load's number is not in the view.
        const step = yield* Ref.modify(state, (current) =>
          startChangeCatchUp(current, pagesWithMore),
        );
        if (step === undefined) {
          return;
        }
        const result = yield* runChangeStep(step);
        if (result === "failed") {
          return;
        }
        if (step.kind !== "changes" || result === "answered") {
          pagesWithMore = 0;
        } else if (result === "more") {
          pagesWithMore += 1;
        }
        const knownAfter = (yield* Ref.get(state)).channel?.changesKnown;
        progressed =
          knownAfter !== undefined && (knownBefore === undefined || knownAfter > knownBefore);
      }
    });

    /**
     * Catches the channel on screen up: its messages (`catchUpMessagesFrom`,
     * after `pagesBefore` pages in a row that said more follow), then the
     * changes to them (`catchUpChanges`), since a catch-up page can replace
     * the run and what it knows of its changes.
     */
    const catchUpFrom = (pagesBefore: number): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (yield* catchUpMessagesFrom(pagesBefore)) {
          yield* catchUpChanges;
        }
      });

    const catchUp = catchUpFrom(0);

    /**
     * Runs a step that looks for newer messages, if any, then catches up
     * with anything it found missing, or the live connection reported
     * meanwhile; a page after the run that said more follow counts as the
     * first of the pages in a row.
     */
    const runCheck = (step: CatchUpStep | undefined): Effect.Effect<void> =>
      step === undefined
        ? Effect.void
        : runStep(step).pipe(
            Effect.flatMap((result) =>
              result === "failed" ? Effect.void : catchUpFrom(result === "more" ? 1 : 0),
            ),
          );

    /** Looks for newer messages in the channel on screen, and waits for the answer. */
    const checkForNewer = Effect.flatMap(modifyState(startCheckForNewer), runCheck);

    const channelAdvanced = (key: ChannelKey, position: Position | undefined) =>
      Effect.gen(function* () {
        if (position === undefined) {
          // An older Worker's notice says no position: nothing tells how far
          // the channel got by time, so the channel on screen looks for
          // itself. Another channel looks when it is opened.
          if (isOnScreen(yield* Ref.get(state), key)) {
            yield* checkForNewer;
          }
          return;
        }
        // Not told to the window: the number is not in the view.
        yield* Ref.update(state, (current) => raiseLatestKnown(current, key, position));
        yield* catchUp;
      });

    const messagesChanged = (
      key: ChannelKey,
      change: number,
      reactionOnly = false,
      copied = false,
    ) =>
      Effect.gen(function* () {
        // Not told to the window: the number is not in the view.
        const current = yield* Ref.updateAndGet(state, (latest) =>
          raiseLatestChange(latest, key, change),
        );
        if (isOnScreen(current, key) && copied && current.channel?.run === undefined) {
          // Messages the Slack history copy wrote into a channel shown with
          // none: its newest page brings them (no run takes late inserts).
          yield* checkForNewer;
          return;
        }
        if (isOnScreen(current, key) && reactionOnly) {
          // A reaction alone: one read a moment later for every reaction
          // heard meanwhile, at a random time so apps do not read together
          // (`reactionReadDelayMillis`). A read already set is left as it is.
          const delay = yield* Random.nextIntBetween(
            reactionReadDelayMillis.min,
            reactionReadDelayMillis.max,
          );
          yield* FiberMap.run(
            reactionReadTimers,
            channelKeyText(key),
            Effect.sleep(delay).pipe(Effect.andThen(catchUpChanges)),
            { onlyIfMissing: true },
          );
          return;
        }
        if (isOnScreen(current, key)) {
          yield* catchUpChanges;
          return;
        }
        // Every app hearing the channel hears this at once: a random wait
        // spreads their reads out (`cachedPassDelayMillis`).
        const delay = yield* Random.nextIntBetween(
          cachedPassDelayMillis.min,
          cachedPassDelayMillis.max,
        );
        yield* catchUpCachedChangesAfter(key.accountId, key.workspaceId, delay);
      });

    /**
     * What a seen position changed on another computer did to the threads
     * shown can be learnt only from a read: its `ThreadRead` notice may have
     * been lost while this app slept, and the channels' sequences say
     * nothing of threads. So, after a live open or passed check, the newest
     * page of the channel on screen is read again, quietly, for its thread
     * summaries alone (a Slack person's new name moves their messages'
     * `change`, which the catch-up of changes reads): the summaries move
     * forward (`withSummariesFrom`, and the
     * cache's forward-only statements) on the main list, the open thread's
     * parent and the cached run. The page never enters as a stretch: a page
     * past the run's end would replace the run and drop the history loaded
     * before it, which only the catch-up's feed pages may extend. A failure
     * changes nothing and says nothing.
     */
    const refreshThreadSummaries = (session: SignedInSession, key: ChannelKey) =>
      Effect.gen(function* () {
        const answer = yield* server
          .listMessagesByPosition(session.token, key.workspaceId, key.channelId, {
            limit: messagePageSize,
          })
          .pipe(Effect.result);
        if (Result.isFailure(answer)) {
          yield* Effect.logWarning(
            `Reading the threads' summaries again failed: ${describeFailure(answer.failure)}`,
          );
          return;
        }
        const { messages } = answer.success;
        yield* cache.saveSummaries(key, messages);
        yield* updateState((current) => withSummariesFrom(current, key, messages));
      });

    const catchUpWorkspace = (
      session: SignedInSession,
      workspaceId: string,
    ): Effect.Effect<ChannelSequences | undefined> =>
      Effect.gen(function* () {
        // Read before the request goes out: see `keepOnlyChannels` below.
        const channelSavesBefore = yield* cache.channelSaves(session.accountId, workspaceId);
        // What was heard before it, which its answer may correct downwards
        // (`settleLatestKnownOfWorkspace`).
        const heard = yield* Ref.get(state);
        const answer = yield* server
          .listChannelSequences(session.token, workspaceId, { positions: true })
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
              yield* stopCachedPasses((key) => key === `${session.accountId} ${workspaceId}`);
              yield* channels.workspaceGone(session, workspaceId);
            }
            return undefined;
          }
          if (failure instanceof NotSignedIn) {
            yield* checkAccountsLater;
            return undefined;
          }
          // As before there was this request: the channel on screen looks
          // for itself.
          if (onScreenHere) {
            yield* checkForNewer;
          }
          return undefined;
        }
        // The live connection opened or passed a check, and the server
        // answered: whatever waits to be sent goes now.
        yield* noteSuccess(session.accountId, session.token);
        yield* connectionReturned(session.accountId);
        const sequences = answer.success.channels;
        const listed = sequences.map((channel) => channel.channelId);
        const unlisted = answer.success.unlistedConversationIds;
        // The answer lists every channel the person is in there, so a cached
        // channel it leaves out is gone for them: removed from a private
        // channel while another workspace was on screen, where no channel
        // list loads. Only for the session the answer speaks for, and the
        // cache gives way to a channel list saved since the request went out.
        if (yield* isCurrentSession(session)) {
          yield* cache.keepOnlyChannels(
            session.accountId,
            workspaceId,
            listed,
            unlisted,
            channelSavesBefore,
          );
        }
        // Not told to the window: the numbers are not in the view.
        yield* Ref.update(state, (current) =>
          settleLatestKnownOfWorkspace(current, session.accountId, workspaceId, sequences, heard),
        );
        yield* catchUpCachedChanges(session.accountId, workspaceId);
        if (!onScreenHere) {
          return answer.success;
        }
        // The server can be reached again: an open thread that did not load
        // tries again.
        yield* Effect.forkIn(threads.retry, scope);
        if (!sequences.some((channel) => channel.channelId === onScreen.channelId)) {
          // A channel the person only views is not in the answer.
          yield* checkForNewer;
          return answer.success;
        }
        yield* catchUp;
        yield* refreshThreadSummaries(session, onScreen);
        const confirmed = yield* Ref.modify(state, (current) => {
          const next = confirmUpToDate(current, onScreen);
          return [next !== current, next] as const;
        });
        if (confirmed) {
          yield* settleAndPublish;
        }
        return answer.success;
      });

    /**
     * An older page can lower what the run knows of its changes (it was read
     * before one) or raise the latest change heard (its `latestChange`), so
     * the changes are caught up after it, as after every other load. In the
     * background: the window's "Load older" waits for nothing more.
     */
    const catchUpChangesAfterOlder = Effect.forkIn(catchUpChanges, scope).pipe(Effect.asVoid);

    const loadOlder = (accountId: string, workspaceId: string, channelId: string) =>
      Effect.gen(function* () {
        yield* setNotice(null);
        const key = { accountId, workspaceId, channelId };
        if (!(yield* onScreenOrLog(key, "load older messages"))) {
          return;
        }
        const started = yield* modifyState((current) => startOlderLoad(current, key));
        if (started === undefined) {
          return;
        }
        // The cache first, when its run holds the position just before.
        const cached = yield* cache.messagesBefore(started, started.before, messagePageSize);
        if (cached !== undefined) {
          yield* threads.start(
            yield* modifyState((current) =>
              finishOlderLoad(current, started, { kind: "cached", stretch: cached }),
            ),
          );
          yield* catchUpChangesAfterOlder;
          return;
        }
        const { token } = started;
        if (token === undefined) {
          // Without a token the server cannot be asked: as when it cannot be reached.
          yield* modifyState((current) => finishOlderLoad(current, started, { kind: "failed" }));
          return;
        }
        const channelSavesBefore = yield* cache.channelSaves(
          started.accountId,
          started.workspaceId,
        );
        const answer = yield* server
          .listMessagesByPosition(token, started.workspaceId, started.channelId, {
            beforePosition: started.before,
            limit: messagePageSize,
          })
          .pipe(Effect.result);
        if (Result.isSuccess(answer)) {
          yield* cache.saveMessages(started, beforePageStretch(answer.success, started.before));
          yield* threads.start(
            yield* modifyState((current) =>
              finishOlderLoad(current, started, { kind: "loaded", page: answer.success }),
            ),
          );
          yield* noteSuccess(started.accountId, token);
          yield* catchUpChangesAfterOlder;
          return;
        }
        yield* loadFailed(
          "Loading older messages",
          { ...started, token },
          channelSavesBefore,
          answer.failure,
          (current) => finishOlderLoad(current, started, { kind: "failed" }),
        );
      });

    return {
      stopCachedPasses,
      catchUpChanges,
      catchUp,
      runCheck,
      checkForNewer,
      channelAdvanced,
      messagesChanged,
      catchUpWorkspace,
      loadOlder,
    };
  });

export type MessagesCatchUp = Effect.Success<ReturnType<typeof makeMessagesCatchUp>>;
